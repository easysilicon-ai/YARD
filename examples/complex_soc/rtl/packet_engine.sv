// Multi-cycle transform with an explicit FSM and a traceable helper function.
module packet_engine (
    input  logic clk,
    input  logic rst_n,
    input  logic enable,
    input  logic [31:0] xor_key,
    input  logic in_valid,
    output logic in_ready,
    input  logic [31:0] in_data,
    output logic out_valid,
    input  logic out_ready,
    output logic [31:0] out_data,
    output logic packet_done,
    output logic [31:0] processed_count,
    output logic [31:0] checksum
);
    typedef enum logic [2:0] {IDLE, CAPTURE, TRANSFORM, EMIT} state_t;
    state_t state;
    logic [31:0] captured_word;
    logic [7:0] sequence_number;
    logic [31:0] transformed_word;

    function automatic logic [31:0] mix_word(
        input logic [31:0] data,
        input logic [31:0] key,
        input logic [7:0] seq
    );
        logic [31:0] rotated;
        begin
            rotated = {data[23:0], data[31:24]};
            mix_word = rotated ^ key ^ {24'h0, seq};
        end
    endfunction

    assign in_ready = enable && (state == IDLE);
    assign out_valid = (state == EMIT);
    assign out_data = transformed_word;

    always_ff @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            state <= IDLE;
            captured_word <= '0;
            transformed_word <= '0;
            sequence_number <= '0;
            processed_count <= '0;
            checksum <= '0;
            packet_done <= 1'b0;
        end else begin
            packet_done <= 1'b0;
            unique case (state)
                IDLE: if (in_valid && in_ready) begin
                    captured_word <= in_data;
                    state <= CAPTURE;
                end
                CAPTURE: begin
                    transformed_word <= mix_word(captured_word, xor_key, sequence_number);
                    state <= TRANSFORM;
                end
                TRANSFORM: begin
                    state <= EMIT;
                end
                EMIT: if (out_ready) begin
                    checksum <= checksum ^ transformed_word;
                    processed_count <= processed_count + 1'b1;
                    sequence_number <= sequence_number + 1'b1;
                    packet_done <= 1'b1;
                    state <= IDLE;
                end
                default: state <= IDLE;
            endcase
        end
    end

    property p_output_stable_under_backpressure;
        @(posedge clk) disable iff (!rst_n)
            out_valid && !out_ready |=> out_valid && $stable(out_data);
    endproperty
    assert property (p_output_stable_under_backpressure);

    property p_done_has_valid_output;
        @(posedge clk) disable iff (!rst_n) packet_done |-> $past(out_valid && out_ready);
    endproperty
    assert property (p_done_has_valid_output);
endmodule
