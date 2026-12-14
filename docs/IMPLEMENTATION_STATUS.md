# Yard M0–M4 验收记录

目标：完成对标 Verdi 的 MVP 开发计划。五个主里程碑 M0、M1、M2、M3、M4 均已有可运行实现和验收证据；这不代表覆盖 Verdi 的全部商业产品能力。

## 已有可复核实现

| 要求 | 实现位置 | 验证 |
| --- | --- | --- |
| 固定 Surfer 源码与桥接版本 | `integration/surfer.lock.json`、`patches/surfer-yard-v1.patch` | 本地真实 WASM 构建、patch 哈希 |
| 对比 Verilator 导出阶段 | `scripts/yard.py`、`docs/ast-comparison.json` | 普通 JSON 与 elaboration JSON 实际比较 |
| 项目 manifest 与 Verilator 调用 | `scripts/yard.py`、`examples/*/yard.json` | demo、complex SoC、SPI、UVM、AXI-Lite 索引 |
| SQLite 与构建源码快照 | `scripts/yard.py` | 内容变更、include/filelist/环境失效、失败保留旧库回归 |
| 展开实例与源码位置 | `scripts/yard.py`、`src/main.ts` | 重复实例、参数、generate、实例数组、词法 token 位置 |
| Monaco 只读源码、定义与实例位置 | `src/main.ts` | UI 源码点击、引用定位、上下文切换 |
| 真实 FST 与 Surfer 嵌入 | `src/waveform.ts`、`integration/surfer-host.js` | Chromium 中执行实际 WASM；未使用波形 mock |
| 波形与源码双向联动 | `src/main.ts`、Surfer patch | 单击信号名保留源码位置和追踪进度，双击波形跳转到对应实例的 Driver |
| 精确时间、保存恢复、重载 | 同上 | 9007199254740993 tick、实例/波形/游标恢复、清理旧显示行 |
| 缺失/歧义/位宽/构建一致性 | `scripts/yard.py` | 显式状态、sidecar 哈希、外部波形 unverified |
| 原生桌面入口 | `src-tauri/` | Rust 构建与 macOS app bundle；独立 `tauri://localhost` 应用的本地 FST/绑定/添加信号/整数游标通过 |
| 大工程分页与预算 | `examples/stress/`、`scripts/benchmark-m4.py` | 8193 实例、45062 信号；首次索引、缓存、P95、RSS 均通过预算 |
| 后台进度与取消 | `src-tauri/src/jobs.rs`、`scripts/dev.mjs`、`src/api.ts` | Rust 单元测试和浏览器真实索引取消；保留取消前数据库 |
| 诊断 | `scripts/yard.py`、`src/main.ts` | Verilator、工程、缓存、磁盘、SQLite、波形和日志结构化检查 |
| 发布包 | `scripts/build-sidecar.sh`、`scripts/package.sh`、`.github/workflows/package.yml` | macOS 0.2.0 app/DMG 和自包含 adapter 原生 smoke 通过；Ubuntu CI 生成 deb/AppImage |

## 2026-11-14 增量：大工程性能与 Verdi 风格联动

| 方面 | 实现 | 证据 |
| --- | --- | --- |
| 模块级分析模板 | `scripts/yard.py` `module_template`、`scripts/trace_index.py` | 压力样例计数与旧实现一致（8193/45062/49154/90115）；首次索引 7.9 s → 2.9 s |
| 索引 schema 3 | 实例/符号/语句加索引列，`stmt_templates` 去重常量 payload，建库关闭 journal 并批量写入 | 65537 实例、360454 信号：156 s → 25 s，峰值 RSS 1.06 → 0.88 GiB，数据库 956 → 765 MB |
| 交互查询 | dev server 改为长驻 `serve` adapter；SQLite 连接缓存；`ancestors` 一次返回祖先链 | `docs/m4-performance.json`：P95 0.2–13 ms（原 41–46 ms，基本是 Python 进程启动开销） |
| 全设计信号搜索 | `signal_search`：同名先列出，通配符/层级片段，按索引顺序分页，层级片段先收窄实例 | 360454 信号：5–100 ms |
| 波形绑定 | `bind store` 写 `.yard/bindings-*.sqlite`，信号随查询附带 `binding`；`wave_lookup` 反查 | 36 万个 dump 信号绑定 4.5 s，浏览器只收摘要（旧方式响应 97 MiB） |
| 波形双击 → 源码 Driver | Surfer 补丁记录双击行与吸附时间（`activation`），Yard 跳到第一个静态 Driver 并移动游标；声明处初始化排在真实赋值之后，无 Driver 时回退到声明 | e2e “double-clicking a waveform edge jumps to the signal driver…”、“…ranks real assignments before the declaration initializer”（去掉排序后会失败） |
| 游标吸附修正 | 补丁在查行前扣除时间轴/滚动偏移；固定版本的波形区点击从不吸附跳变沿 | 双击后 `cursor` 精确为跳变时间（115000） |
| 源码 ↔ 波形选择同步 | 已显示的信号在源码选中时同步 focus Surfer 行 | e2e |
| 信号过滤/端口/批量加波形 | INSTANCE SIGNALS 过滤、端口、→波形；TRACE“全部加入波形” | e2e “design-wide signal search…” |
| 悬停与编辑器功能 | 显式加载 Monaco hover/find/contextmenu/folding/bracketMatching（此前未加载，右键菜单/悬停/查找均不可用） | e2e 悬停断言 |
| 快捷键 | Alt+D/L/W/U、Alt+←/→ | — |

本轮验收（2026-11-14，arm64 macOS）：`tests/` 25 项 Python 回归通过（`docs/backend-tests.txt`）；`src-tauri` 3 项 Rust 单元测试通过；10 项浏览器端到端测试通过（`docs/browser-tests.txt`），整套连续重复 3 次 30/30 通过；`npm run build` 通过；重新打包 app/DMG 后 `scripts/smoke-native.py` 通过（`docs/native-smoke.json`）。`docs/m4-ui-performance.json`：首批 250 行展开 72–90 ms（测量前等待打开流程结束），帧间隔 P95 16.7 ms。UI 基准运行中出现过 2 次 60 s 打开超时（共 7 次），之后 15 次以上连续打开均未复现，原因未定位。

边界：源码区仍不显示游标处的运行时信号值，双击跳的是声明而非“实际驱动这次跳变的语句”（动态因果追踪仍属后续阶段）。

## M4 工程化与发布

- Rust 和浏览器开发后端都用独立任务管理器执行长任务，进度通过 stderr 结构化事件上报。取消会终止进程组；索引先写 `design.new.sqlite`，只有成功后才原子替换旧库。
- hierarchy 和实例信号采用 offset/limit 查询，每页 250 条，并提供继续加载。压力样例含 8193 个实例、45062 个符号、49154 个语句和 90115 条追踪边。
- `docs/m4-performance.json` 记录首次索引 7.71 秒、缓存打开 101 毫秒、峰值子进程 RSS 约 228 MiB；五类后端查询 P95 为 41–46 毫秒。`docs/m4-ui-performance.json` 记录缓存打开 263 毫秒、首批 hierarchy 展开 172 毫秒、帧间隔 P95 16.8 毫秒。两份报告均通过固定预算。
- 诊断窗口直接给出可操作的 error/warning/info，并附相关路径和构建日志，不要求用户从 Python 异常中猜测环境问题。
- PyInstaller 6.22.2 把 adapter 和 `trace_index` 打成 Tauri external binary。macOS 发布应用在故意设置无效 `YARD_PYTHON` 的情况下完成 IPC、真实 FST、绑定、加信号与精确游标 smoke，证明运行时走内置 sidecar。
- `scripts/package.sh` 按宿主平台生成 macOS app/DMG 或 Linux deb/AppImage；GitHub Actions 定义了 macOS 14 与 Ubuntu 22.04 的构建及产物上传。当前本机实测的是 arm64 macOS；Linux 需在 Ubuntu runner 或 Linux 主机执行该工作流完成产物验收。

## M3 静态追踪

- `scripts/trace_index.py` 为每个实例建立 statement / data / control / port 边与调用点索引。查询按深度和边数限制，停止环路，保留多个候选驱动以及常量赋值。
- UI 的 Drivers / Loads 支持控制依赖开关、深度配置、信号声明和语句位置跳转；表达式与分支条件可展开查看。调用列表可以进入 function/task 定义，导航历史可以返回。
- `examples/trace` 验证两级不同实例的端口穿越、拼接/切片、时钟/使能控制、常量分支和调用位置；测试还覆盖自反馈、多赋值、动态写下标、未解析层级引用不误绑及预算截断。
- 源码 Driver/Loads 导航会穿过连续 input/output 端口边并落到首个数据语句；CELL 的 AST 实例名可在 Monaco 中直接点击进入子实例定义。complex SoC 回归覆盖 `dut.ingress_full → u_ingress_fifo.full → level`。
- 原始 PULP SPI 工程索引得到 592 个语句/端口节点、2059 条依赖边。从 `spi_sdo0` 可经 `u_spictrl.u_txreg.data_int`、FIFO 和寄存器接口追到 `PWDATA`；从 `PWDATA` 查询 loads 也能返回串行输出。完整样本保存在 `docs/spi-trace.json`。

## 测试样本与证据

- `tests/test_adapter.py`、`tests/test_trace.py`：18 项真实 Verilator elaboration/追踪回归，通过。
- `src-tauri/src/jobs.rs`：2 项后台进度与进程组取消单元测试，通过。
- `tests/e2e/navigation.spec.ts`：6 项真实波形、静态追踪、Verdi 风格源码导航、大工程分页、诊断和取消端到端测试，通过。
- demo 自检：`examples/demo/.yard/simulation.log` 中 `YARD_DEMO_PASS`。
- complex SoC 自检：17 个实例、193 个信号、260 条语句和 654 条追踪边；`examples/complex_soc/.yard/simulation.log` 中 `YARD_COMPLEX_SOC_PASS`，并生成真实 FST。
- SPI 原始 RTL + C++ APB 工作负载：`examples/spi/.yard/simulation.log` 中 50000 次命令寄存器读回通过。
- UVM 原始 `data0_test`：`examples/uvm/.yard/simulation.log` 中 UVM_ERROR=0、UVM_FATAL=0；输出 FST。
- macOS 独立包：`docs/native-smoke.json` 记录发行版内置 adapter 的实际 IPC 验收，`python3 scripts/smoke-native.py` 可复现。
- Slang 11.0.0 检查 demo：0 errors、0 warnings。
- `docs/benchmark.json`：浏览器加载、查询 P95、WASM linear memory 与 Surver 同文件对比；本机运行，未清 OS 文件缓存。
- `docs/wave-metrics.json`：wellen 读取完整信号的时间表、唯一信号、变化数量、解码大小。
- `docs/ast-comparison.json`：样例 early/normal JSON 节点统计。early 阶段保留 49 个 VARREF、6 个 ASSIGNDLY，normal 分别为 43、3；early 不生成 meta，因此适配器使用完整路径模式并独立采集预处理依赖。

SPI 性能样本为一个中等规模 IP 工作负载：14 个层级节点、291 个设计符号，FST 约 740 KiB，500022 个时间点、1050188 次变化（按唯一信号计，含初值）。不是 SoC 级大波形的性能证明。

浏览器波形列表默认不包含参数，wellen 文件级变量数包含参数等实体，两者统计口径不同。WASM 内存是线性内存容量，不能当成整个应用 RSS；浏览器中的连续加载会复用已分配内存。Surver 当前用于路线验证与基准，其 URL 尚未接入桌面项目打开流程。

## 已发现的外部问题与实现边界

- 本地 AXI accelerator 的 `comp_wrapper_tb16_stress` 在当前 Verilator 报 3 项数组元素类型不等价错误。保留可复现配置 `examples/axi/stress-probe.json` 与日志 `examples/axi/.yard/stress-probe/index.log`；最终 AXI 配置使用该仓库可运行的 AXI-Lite wrapper。SPI 与 UVM 的原始 RTL 均未改动。
- Verilator 未修改。若后续必须补充编译器 provenance/trace metadata，将遵照用户指示先在 `../verilator` 建立专用分支。
- `--debug-exit-elab` 是固定本地版本的内部探针；schema/工具指纹用于缓存隔离，尚未承诺通用 Verilator 版本兼容。
- 转义名字通过本地 Verilator 的已验证 `prettyName` 转换映射；重名碰撞返回歧义。更复杂重命名与优化缺口仍需后续显式 compiler provenance。
- M3 已实现跨端口 driver/load、赋值读写、if/case/事件控制、表达式和调用导航。图是信号粒度的静态候选：切片/拼接保留表达式，动态下标、ref/inout、实例数组连接、函数副作用摘要等标明保守边界；不声称逐 bit 精确或动态因果。显式 `VARXREF` 层级引用当前返回未解析边界，不把其他实例的同定义信号误认为本实例信号。
- 静态函数/task 调用通过 AST `taskp` 指针定位定义；运行时 virtual/DPI/class 的完整调用图、自动变量值和 interprocedural 精确数据流不在本次支持范围。
- 支持已有 UVM 测试的 HDL hierarchy 与波形，不把 runtime class 对象混进静态实例树。UVM component/object 与 SVA attempt 调试仍属于后续计划。
- 完整 SoC 和超大 FST 仍需要按具体项目另建容量基线；本次 M4 固定的 hierarchy 压力样例验证索引和 DOM 分页，不等同于 SoC 级波形内存证明。

## 工程选择

遵循原计划的 Tauri/Rust 桌面宿主 + Monaco + Surfer。Verilator JSON 适配和 SQLite 查询先用 Python 标准库独立进程实现，以便直接验证本地编译器语义；Rust 负责异步宿主与文件协议。此边界是原型实现选择，不改变数据模型或产品工作流。

波形事件通过版本固定的 frame-queue snapshot 桥接，每 120 ms 检查选择与游标，不依赖未实现的 WCP 反向事件。整数时间走十进制字符串到 Rust BigInt；没有先经过 JavaScript Number。

## 桌面 WebView 验证说明

实际运行 Tauri/WKWebView，而非仅编译通过。当前桌面会话的 WebView 被系统标为 hidden，导致绘制帧暂停；Surfer 补丁允许隐藏状态下处理和 UI 同源的异步/命令队列，窗口显示时仍使用正常绘制。浏览器测试负责真实画布点击验证，原生 smoke 负责本地文件协议、Rust/Python RPC、FST 加载/绑定、加信号与精确整数游标。没有把隐藏窗口的屏幕截图当成绘制成功证据。

参考实现依据：[eframe WebRunner](https://docs.rs/crate/eframe/0.36.1/source/src/web/web_runner.rs)、[Tauri 本地文件协议](https://v2.tauri.app/reference/javascript/api/namespacecore/)。Tauri 的文件匹配配置显式允许 `.yard` 这类隐藏目录，避免合法波形请求返回 403。

## 当前性能记录

2026-09-09 本机连续打开 demo / SPI / UVM：分别约 1.47 / 1.26 / 1.05 秒；实例查询 P95 约 110 / 101 / 111 ms。SPI WASM 线性内存容量约 26.1 MiB，Surver 同文件新视图约 1.27 秒。

2026-09-10 桌面 IPC 优化：PyInstaller 单文件 adapter 每次冷启动中位数约 4126 ms；改为应用生命周期内长驻进程后，首轮预热约 3622 ms，后续 9 次 SQLite RPC 中位数约 0.58 ms、最大约 0.75 ms。

M4 压力样例首次索引 7.71 秒、缓存打开 101 毫秒、峰值子进程 RSS 约 228 MiB，后端查询 P95 低于 47 毫秒；浏览器首批 250 行 hierarchy 展开约 172 毫秒，120 帧采样间隔 P95 16.8 毫秒。测量未清 OS 文件缓存，机器与完整原始数据保存在两份 JSON 报告中。
