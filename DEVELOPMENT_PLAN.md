# Yard 开发计划：基于 Verilator 与 Surfer 的 HDL 调试工作台

编写与实施日期：2026-09-09。当前目标是完成计划前 80%，按五个主里程碑交付 M0–M3；M4 保留为工程化发布阶段。百分比表示里程碑范围，不表示达到商用 Verdi 的 80% 能力或完成原估算 80% 工时。

实现和验收记录见 [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md)，运行方法见 [README.md](README.md)。下文保留原规划与长期边界；当前实现采用 Rust 桌面宿主和 Python JSON/SQLite 适配服务。

## 当前交付状态

- [x] M0：固定 Surfer 版本、JSON 导出探针、真实 FST 联动和性能记录。
- [x] M1：manifest、源码快照、SQLite、参数/generate hierarchy、源码导航和缓存。
- [x] M2：Surfer 嵌入、实例绑定、双向导航、整数时间、重载及会话恢复。
- [x] M3：静态 driver/load、端口穿越、表达式/控制条件、函数/task 调用导航及真实 SPI 闭环。
- [ ] M4：大型工程性能与交互预算、取消/进度、Linux 打包、发行依赖与安装器。

上述完成状态以验收记录中列出的语言和工程样本为边界；复杂层级引用、动态对象与精确逐 bit 数据流不会被静默当作已支持。

## 1. 目标与边界

以本地 `../verilator` 为仿真器和主要语义来源，实现接近 Verdi 常用工作流的独立桌面工具：项目加载、展开后的设计 hierarchy、源码导航、静态信号追踪、波形展示，以及源码和波形双向联动。

第一版面向仿真结束后的离线调试，代码区只读，不展示时间游标处的实际信号值。波形区保留正常的数值展示。默认开发验证平台为 macOS，工程使用平台为 Linux；具体发行版和机器配置在 M0 固定。

第一版交互闭环：

1. 打开项目配置与对应的 FST。
2. 从 hierarchy 选择一个具体实例，跳到实例化位置或模块定义。
3. 从代码选择信号，查看声明、引用、驱动和负载，并加入该实例的波形。
4. 从波形选择信号，反向选中 hierarchy 中的实例，并定位其声明或候选驱动位置。
5. 在不同驱动、端口连接和调用位置间前进/后退，保存会话后能够恢复。

“追踪代码”分为三个层次：

| 层次 | 内容 | 范围 |
| --- | --- | --- |
| 符号导航 | 定义、引用、实例化、静态可解析的函数/task 调用 | MVP |
| 静态连接追踪 | 赋值读写、端口连接、跨层 driver/load、条件与表达式上下文 | MVP 的主要能力 |
| 动态因果追踪 | 某次跳变实际由哪个进程、哪条语句、哪次调度导致 | 后续独立阶段，需要运行时记录 |

FST 中的变化与时间本身不足以恢复实际执行语句。MVP 展示静态候选驱动，不把游标时间对应的候选源码宣称为实际执行路径。

暂缓：完整 schematic、门级/SDF 调试、在线单步、回放执行、完整 UVM 对象浏览、transaction 数据库、完整 SVA attempt 可视化、多仿真器私有数据库兼容。

## 2. 已核实的基础

### 本地 Verilator

实际执行 `env LC_ALL=C LANG=C ./bin/verilator --version`，返回：

```text
Verilator 5.051 devel rev v5.050-288-gd8643374e
```

阅读并核实：

- `docs/guide/exe_verilator.rst` 中的 `--json-only`、metadata 输出、`--trace-fst`、`--trace-structs`。
- `docs/internals.rst` 中 `.tree.json` / `.tree.meta.json` 结构：源码范围 `loc`、原始名字 `origName`、文件表与节点引用。
- `src/Verilator.cpp` 中 elaboration、JSON 输出和后续转换的阶段顺序。
- `src/V3AstNodes.cpp` 中模块、实例、端口等节点的 JSON 导出。

使用现有 `test_regress/t/t_json_only_begin_hier.v`，运行 `--json-only --no-std --no-json-edit-nums --top-module test`，输出到临时目录。成功读取 JSON 和 metadata，观察到 MODULE、GENBLOCK、CELL、VAR，以及 CELL 的 `modp` 引用和 `loc`。

这验证了 hierarchy 与源码关联的起点，并未验证完整工程的映射、driver/load 覆盖率或 UVM/SVA 调试能力。本次没有修改 Verilator，也没有运行完整回归。

### Surfer

官方文档列出 VCD、FST、GHW 等格式；官方仓库说明可通过 WASM/iframe 嵌入，并提供外部控制接口。Surver 可以在服务器侧提供波形数据。[格式文档](https://docs.surfer-project.org/book/)、[集成说明](https://gitlab.com/surfer-project/surfer)。

WCP 文档提供加载波形、加入信号、聚焦、设置时间和视口等控制命令；其公开事件列表不足以证明所需的全部选择和游标回调已经可用。因此双向联动需要实际核实固定版本，并可能增加少量事件桥接。[WCP](https://gitlab.com/waveform-control-protocol/wcp)。

Surfer 的低层消息注入接口明确不稳定，不能让业务代码直接依赖其内部枚举。[integration.js](https://gitlab.com/surfer-project/surfer/-/raw/main/surfer/assets/integration.js)。

上游文档随 main 变化，以上是能力核查，不是版本锁定。M0 必须固定可构建 commit，并记录实际协议能力。Surfer 项目标注的许可证为 EUPL-1.2。[项目主页](https://surfer-project.org/)。

## 3. 技术方案

建议采用独立桌面应用：Tauri 2 + TypeScript UI + Monaco 只读源码区 + Rust 后端 + Surfer 波形视图。Tauri 提供 Rust 与 WebView 的组合；Monaco 提供代码显示与导航交互的基础，SystemVerilog 语义由 Yard 后端负责。[Tauri 架构](https://v2.tauri.app/concept/architecture/)、[Monaco](https://microsoft.github.io/monaco-editor/)。

```mermaid
flowchart LR
    P[项目配置与源码快照] --> V[本地 Verilator]
    V --> J[语义导出与适配器]
    J --> D[Yard Design DB]
    V --> S[仿真程序]
    S --> F[FST 波形]
    F --> W[Surfer / Surver]
    D --> B[实例与波形映射服务]
    W <--> B
    D --> H[Hierarchy]
    D --> C[Monaco 源码区]
    B <--> U[统一导航状态]
    H <--> U
    C <--> U
    U <--> W
```

模块职责：

| 模块 | 责任 |
| --- | --- |
| Project Manager | 读取 filelist、include、define、top、参数与工作目录；记录实际编译命令 |
| Verilator Adapter | 将版本相关 JSON 转成稳定的内部模型；检查缺失信息 |
| Design DB | 源码、定义、实例、符号、读写引用、端口连接与来源关系 |
| Trace Engine | 按实例查询 driver/load、穿越端口和静态调用关系 |
| Waveform Adapter | 封装 Surfer 加载、加入信号、选择、游标与回调 |
| Mapping Service | 建立实例符号与 FST 信号、别名及切片的映射 |
| Navigation State | 统一工程、运行、实例、符号、时间和导航历史 |
| UI | hierarchy、源码、波形、追踪结果、诊断与会话 |

优先用 Surfer 完成波形解析和绘制，Yard 不重新实现波形渲染。嵌入本地打包的 WASM，先测试代表性 FST；大波形评估 Surver 原生后端，不能假设服务端模式消除了客户端全部内存和绘制瓶颈。只有实测无法达标，才决定是否改用 Surfer 原生 UI 集成。

VS Code 扩展可以作为快速验证载体，但本计划的交付目标是独立桌面工作台。直接在 Surfer 原生界面增加所有 IDE 功能也是可选路线，不过会把源码区和产品布局更深地耦合到 Surfer 内部，M0 后再根据性能结果决定是否调整。

## 4. 语义与数据设计

### 4.1 Verilator 是已编译设计的权威来源

不先引入第二套完整 elaborator。你维护的 Verilator 有自定义语言支持，使用另一套前端生成主 hierarchy 可能导致 generate、参数、class 或 assertion 语义不一致。

短期通过 JSON 适配器完成原型；长期按实际缺口增加独立、带版本的调试元数据导出。普通 `--json-only` 会经历部分转换，不应假设它保留所有原始语法、引用和断言结构。

分两个导出点设计：

1. elaboration/type resolution 后、破坏源码关系的转换前，保留定义、实例关系、源码读写与表达式来源。具体阶段需通过样本验证；现有内部 `--debug-exit-elab` 可用于探测，不作为稳定产品接口。
2. trace declaration 阶段记录最终波形名字与上述实例符号的对应关系，用于处理重命名、别名和优化。

若优化、克隆或 lowering 会丢失来源，显式传递 provenance；必要时保留多个源节点与一个生成节点的关系。不能通过匹配生成的 C++ 名字代替语义映射。

后续可接入 slang 做编辑态语义服务，但不会覆盖本次实际仿真构建的实例身份。

### 4.2 定义和实例必须分开

同一个模块定义可能出现在 `tb.dut.u0`、`tb.dut.u1`，两者代码位置相同但波形不同。界面始终显示当前实例上下文；从文件直接进入定义时，若实例不唯一，显示实例选择器。

JSON 中的模块和 CELL 引用图要从指定 top 遍历为实例树，不能直接把 MODULE 节点列表当 hierarchy。generate、实例数组和参数特化都要保留来源与实际展开路径；同一子模块图会在多个父实例下复用。

设计层级与波形 scope 分别建模。未 dump 的信号仍可在设计树中浏览，界面显示无波形状态，不从波形树反推完整项目。

### 4.3 建议的数据实体

| 实体 | 关键内容 |
| --- | --- |
| Build | 构建 ID、工具 commit/二进制指纹、完整有效参数、源码与 include 内容哈希 |
| SourceFile / SourceSpan | 原始路径、可迁移路径、内容哈希、行列范围；宏定义与展开位置按可获得能力记录 |
| Definition | 原始模块/interface/package/class 定义及参数特化关系 |
| Instance | 父实例、定义、generate 下标、实际参数、结构化路径 |
| Symbol | 声明、类型、位宽、方向、数组/字段信息 |
| Reference / Statement | 符号读取/写入、源码位置、所属语句、控制条件与调用 |
| Connection | 父子端口、方向、表达式、拼接和位切片 |
| WaveBinding | 运行 ID、实例符号、波形标识、切片、别名、匹配状态 |
| Session | 当前实例、文件位置、波形列表、游标、视口与导航历史 |

运行 ID 与构建 ID 分开：同一构建的多次仿真具有不同波形。AST 地址或其缩写只在单次导入中用于解析引用，不作为长期数据库主键。

原型使用 JSON 中间产物；应用查询使用 SQLite 索引。只有 metadata 和索引进入 Design DB，完整波形不复制进 SQLite，不把整棵 AST 传给前端。

### 4.4 波形映射的正确性

映射单位为“具体实例 + 源码符号 + 可选字段/位范围”，不能只比较信号短名。

需要覆盖顶层 wrapper、转义标识符、generate/数组下标、packed/unpacked array、struct、interface/modport，以及同一波形存储对应多个别名。路径内部使用分段结构，不能简单按点切分所有名字。

MVP 先从标准化路径和类型/宽度校验建立严格匹配；歧义返回候选，缺失返回未匹配。编译器的显式映射导出解决真实项目暴露的复杂情况。状态至少区分已匹配、歧义、无对应波形、缺少源码；若没有编译器证据，不猜测缺失是优化还是未 dump。

加载时核对 Build、Run、源码快照。源码变更或波形来自其他构建时显示版本不一致，允许查看但不能静默声称映射准确。

### 4.5 静态追踪的实现边界

建立符号读写、语句和端口表达式图：保留 RHS 数据依赖、LHS 写入、if/case 条件、时钟/复位等控制依赖。连接表达式涉及拼接、切片或转换时展示表达式节点，不强行认成一个信号。

追踪按需遍历，设置深度/节点预算并检测环路。第一版在信号/语句粒度给出结果，精确逐 bit 数据流逐步补全。动态下标、虚方法、DPI、复杂 ref/inout 等无法静态确定的关系要显示保守结果或未解析状态。

## 5. Surfer 联动接口

Yard 自有适配器定义以下操作；这些名称是拟定接口，不代表 Surfer 已经全部实现：

- `loadWaveform`、`addSignals`、`focusSignal`、`setCursor`、`setViewport`。
- `waveformLoaded`、`signalSelected`、`sourceRequested`、`cursorChanged`。

现有能力优先走 WCP；缺失的反向事件通过最小 Surfer 补丁/宿主桥接补齐。波形显示行 ID 与底层信号 ID 分开保存，允许同一信号显示多次。加载/重载后重新建立绑定，不能继续使用上一份波形的显示行 ID。

使用来源标记和关联 ID 防止“波形选中 → 源码选中 → 波形再次选中”的反馈循环。游标变化合并处理，用户正在阅读源码时不随每次时间移动自动跳文件。MVP 按信号选择或显式“追踪驱动”动作定位代码。

时间用整数 tick 与 timescale 表示，内部/前端采用可保精度表示；跨 WCP 时验证其 number 字段在长时间仿真中的精度与单位，必要时扩展协议，不静默转换成丢精度的浮点数。

## 6. 里程碑与验收

以下是工程估算，假设两名熟悉 SystemVerilog、编译器或桌面应用的全职工程师配合，已有可运行 Verilator；不是交付承诺。M0 结束后根据真实项目校正。

| 阶段 | 预计时间 | 交付 | 退出标准 |
| --- | --- | --- | --- |
| M0 技术验证 | 1 周 | 固定 Surfer commit、JSON 探针、波形桥接原型、能力矩阵 | 多实例/generate 样本可准确定位；宿主加信号与波形反向请求源码均跑通；记录代表性 FST 的时间和内存 |
| M1 项目与设计索引 | 2–3 周 | 项目 manifest、Verilator Adapter、Design DB、hierarchy、只读源码区 | 正确处理参数与 generate，跳定义/实例位置；源码快照检查；重开项目复用索引 |
| M2 波形双向联动 | 2–3 周 | Surfer 嵌入、绑定服务、实例上下文、会话保存 | 在重复模块实例之间不会串信号；代码加波形、波形跳代码、重载与缺失/歧义状态可验收 |
| M3 静态代码追踪 | 2–3 周 | 读写索引、driver/load、端口穿越、静态调用导航 | 在选定 RTL 项目中完成端口到内部赋值再到负载的闭环；复杂表达式和未解析边界明确 |
| M4 工程化与发布 | 2–4 周 | 性能优化、取消/进度、诊断、macOS/Linux 安装包 | 两个实际项目跑通完整工作流；性能达到 M0 固定预算；重新加载和缓存失效正确 |

M2 可得到基础联动版本，约 5–7 周；包含静态追踪与工程化的 MVP 合计约 9–14 周。若 M0 发现必须大范围增加 compiler provenance 或原生 UI 集成，需要单独调整范围与估期。单人开发按约 4–7 个月安排更合理。

关键依赖：先确认导出和桥接能力，再固定 schema；先绑定正确，再扩展追踪。实际项目应从 M1 开始持续进入验证，不能全部推迟到最后阶段。

## 7. 验证与性能标准

测试关注用户可观察行为和语义正确性：

- 重复实例、不同参数、嵌套 generate、命名与未命名块、实例数组。
- interface/modport、package、struct/union、切片、拼接、转义名字、宏与 include。
- 一对多别名、缺少 dump、限制 trace 深度、数组/位宽限制造成的缺失。
- 端口连接、组合/时序赋值、多驱动、动态下标、静态 task/function 调用。
- 波形切换/重载、源码修改、旧构建与新波形混用、路径迁移。
- 自动端到端测试验证代码加入的信号确属当前实例，波形反向定位到预期文件和范围。

M0 固定一组小型语义样本、一个中型 RTL 项目、一个真实 UVM 工程，并记录机器、实例/信号数、事件数、文件大小、时间范围和冷/热缓存。文件大小不能单独代表波形负载。

建议初始性能预算：索引已就绪时源码/实例定位 P95 小于 150 ms，典型已加载视口交互达到 30 FPS 以上，长任务可取消并持续报告进度。这些是目标而非已测结果。首次索引、峰值内存、大 FST 加载时间由 M0 实测后定预算；层级与引用列表虚拟化、后台索引和按需查询作为基础设计。

## 8. UVM 与 SVA 后续阶段

仿真器支持 UVM/SVA 并不自动提供其可视化调试数据。第一版可运行 UVM 驱动的测试并调试 RTL 波形；静态 class 定义导航不等于运行时对象浏览。

UVM 分阶段：先导入拓扑快照与结构化 report 日志，再增加 component/object 身份、phase、factory 实际实例类型和 transaction 记录。UVM component hierarchy 与 HDL instance hierarchy 分开显示，通过 virtual interface 等显式关联；动态对象要有生命周期身份，不能仅以 class 名称定位。

SVA 分阶段：先做断言列表与失败事件定位到源码和波形，再做 attempt 生命周期、采样周期和分支路径。失败事件应记录 assertion ID、实例、源码、整数时间及采样/调度语义；复杂多周期性质不能只靠一条 `$error` 文本还原。优化/lowering 前保留原始 property 身份。

基础 UVM 拓扑/report 与 SVA 失败标记可在 MVP 后作为约 4–8 周的独立增量，仍以元数据现状为前提；完整 transaction、attempt 解释和动态因果追踪另立项目估算。

源码区实际信号值可以独立增加：复用实例绑定与游标，查询可见符号的波形值并批量显示。动态容器、未 dump 变量和时间采样语义仍需明确支持范围。

## 9. 建议的首周执行顺序

1. 选定小型 RTL 样本及一个真实工程，保存编译配置和 FST；固定 Surfer 与 Verilator 版本指纹。
2. 对比普通 JSON 与 elaboration 阶段导出，列出定义、引用、端口、宏位置及原始语句的缺口。
3. 从 top 构造实例树，对每个选定信号建立源码位置与 FST 路径的人工可核对映射表。
4. 制作最小工作台，验证宿主添加信号、波形选择回调、实例上下文与精确时间传输。
5. 用真实 FST 测量 WASM 和 Surver 路线，确定 UI 路线、元数据扩展范围以及 M1–M4 的修订排期。

首个里程碑的成果应是“能准确往返跳转的一个真实信号”，随后扩大语义覆盖与工程规模。

## 10. 实施结果（2026-09-09）

M0–M4 已完成并形成 Yard 0.2.0 MVP。M4 增加了长任务进度与进程组取消、原子索引更新、结构化环境诊断、hierarchy/信号分页、自包含 adapter、macOS app/DMG 以及 macOS/Linux CI 打包定义。

固定压力样例包含 8193 个实例、45062 个信号和 90115 条追踪边。本机首次索引 7.71 秒，缓存打开 101 毫秒，五类后端查询 P95 低于 47 毫秒，浏览器帧间隔 P95 为 16.8 毫秒，均通过第 7 节预算。详细命令、原始 JSON 和发行限制见 `docs/IMPLEMENTATION_STATUS.md`、`docs/m4-performance.json`、`docs/m4-ui-performance.json` 与 `packaging/README.md`。
