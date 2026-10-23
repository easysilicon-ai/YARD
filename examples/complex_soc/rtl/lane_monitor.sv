module lane_monitor #(
    parameter int LANE_ID = 0,
    parameter int THRESHOLD = 3
) (
    input  logic clk,
    input  logic rst_n,
    input  logic sample_valid,
    input  logic [31:0] sample_data,
    output logic [31:0] event_count,
    output logic [31:0] accumulated_value,
    output logic threshold_pulse
);
    always_ff @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            event_count <= '0;
            accumulated_value <= '0;
            threshold_pulse <= 1'b0;
        end else begin
            threshold_pulse <= 1'b0;
            if (sample_valid) begin
                event_count <= event_count + 1'b1;
                accumulated_value <= accumulated_value + sample_data + LANE_ID;
                threshold_pulse <= (event_count == THRESHOLD-1);
            end
        end
    end
endmodule

module telemetry_bank #(
    parameter int NUM_LANES = 4
) (
    input  logic clk,
    input  logic rst_n,
    input  logic sample_valid,
    input  logic [31:0] sample_data,
    input  logic [NUM_LANES-1:0] lane_mask,
    output logic [31:0] telemetry_sum,
    output logic threshold_event
);
    logic [31:0] lane_count [0:NUM_LANES-1];
    logic [31:0] lane_total [0:NUM_LANES-1];
    logic [NUM_LANES-1:0] lane_threshold;

    for (genvar lane = 0; lane < NUM_LANES; lane++) begin : generated_lanes
        lane_monitor #(.LANE_ID(lane), .THRESHOLD(lane+2)) u_monitor (
            .clk,
            .rst_n,
            .sample_valid(sample_valid && lane_mask[lane]),
            .sample_data,
            .event_count(lane_count[lane]),
            .accumulated_value(lane_total[lane]),
            .threshold_pulse(lane_threshold[lane])
        );
    end

    always_comb begin
        telemetry_sum = '0;
        for (int index = 0; index < NUM_LANES; index++)
            telemetry_sum = telemetry_sum + lane_total[index];
    end
    assign threshold_event = |lane_threshold;
endmodule
