module mini_soc #(
    parameter int NUM_LANES = 4,
    parameter int FIFO_DEPTH = 8
) (
    input  logic clk,
    input  logic rst_n,
    input  logic psel,
    input  logic penable,
    input  logic pwrite,
    input  logic [11:0] paddr,
    input  logic [31:0] pwdata,
    output logic [31:0] prdata,
    output logic pready,
    input  logic stream_in_valid,
    output logic stream_in_ready,
    input  logic [31:0] stream_in_data,
    output logic stream_out_valid,
    input  logic stream_out_ready,
    output logic [31:0] stream_out_data,
    output logic irq
);
    logic enable;
    logic [31:0] xor_key;
    logic [NUM_LANES-1:0] lane_mask;
    logic [2:0] irq_enable, irq_clear, irq_pending;
    logic ingress_full, ingress_empty, ingress_push, ingress_pop;
    logic egress_full, egress_empty, egress_push, egress_pop;
    logic [31:0] ingress_data, engine_data;
    logic engine_in_valid, engine_in_ready;
    logic engine_out_valid, engine_out_ready;
    logic packet_done, threshold_event, overflow_event;
    logic [31:0] processed_count, checksum, telemetry_sum;
    logic [$clog2(FIFO_DEPTH+1)-1:0] ingress_level, egress_level;

    assign stream_in_ready = enable && !ingress_full;
    assign ingress_push = stream_in_valid && stream_in_ready;
    assign overflow_event = stream_in_valid && !stream_in_ready;
    assign ingress_pop = engine_in_valid && engine_in_ready;
    assign engine_in_valid = !ingress_empty;
    assign egress_push = engine_out_valid && engine_out_ready;
    assign engine_out_ready = !egress_full;
    assign stream_out_valid = !egress_empty;
    assign egress_pop = stream_out_valid && stream_out_ready;

    control_regs #(.NUM_LANES(NUM_LANES)) u_control_regs (
        .clk, .rst_n, .psel, .penable, .pwrite, .paddr, .pwdata, .prdata, .pready,
        .enable, .xor_key, .lane_mask, .irq_enable, .irq_clear,
        .processed_count, .checksum, .telemetry_sum, .irq_pending
    );

    stream_fifo #(.WIDTH(32), .DEPTH(FIFO_DEPTH)) u_ingress_fifo (
        .clk, .rst_n, .push(ingress_push), .push_data(stream_in_data),
        .pop(ingress_pop), .pop_data(ingress_data), .full(ingress_full),
        .empty(ingress_empty), .level(ingress_level)
    );

    packet_engine u_packet_engine (
        .clk, .rst_n, .enable,
        .xor_key, .in_valid(engine_in_valid), .in_ready(engine_in_ready),
        .in_data(ingress_data), .out_valid(engine_out_valid), .out_ready(engine_out_ready),
        .out_data(engine_data), .packet_done,
        .processed_count, .checksum
    );

    stream_fifo #(.WIDTH(32), .DEPTH(FIFO_DEPTH)) u_egress_fifo (
        .clk, .rst_n, .push(egress_push), .push_data(engine_data),
        .pop(egress_pop), .pop_data(stream_out_data), .full(egress_full),
        .empty(egress_empty), .level(egress_level)
    );

    telemetry_bank #(.NUM_LANES(NUM_LANES)) u_telemetry (
        .clk, .rst_n, .sample_valid(packet_done), .sample_data(engine_data),
        .lane_mask, .telemetry_sum, .threshold_event
    );

    irq_controller u_irq (
        .clk, .rst_n,
        .sources({overflow_event, threshold_event, packet_done}),
        .enable(irq_enable), .clear(irq_clear), .pending(irq_pending), .irq
    );
endmodule
