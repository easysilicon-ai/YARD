# 联动样例

仿真顶层 `tb`，1 ns / 1 ps，10 ns 时钟、同步低有效复位。
`counter` 输入 clk/rst_n，输出参数化宽度的 count；每周期加 STEP。
u0 为 8 bit / STEP=1，u1 为 12 bit / STEP=3；两个 generate lane 各一个 8 bit counter。
一个带点的转义标识符用于验证结构化波形路径。测试在负边沿检查结果，输出 FST。
验收：参数位宽与实例独立，generate 下标保留，点击同一源码 count 时使用当前实例。
