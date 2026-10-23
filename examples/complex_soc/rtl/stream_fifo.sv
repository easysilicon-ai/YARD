// Parameterized synchronous FIFO used on both sides of the packet engine.
module stream_fifo #(
    parameter int WIDTH = 32,
    parameter int DEPTH = 8
) (
    input  logic clk,
    input  logic rst_n,
    input  logic push,
    input  logic [WIDTH-1:0] push_data,
    input  logic pop,
    output logic [WIDTH-1:0] pop_data,
    output logic full,
    output logic empty,
    output logic [$clog2(DEPTH+1)-1:0] level
);
    localparam int PTR_W = $clog2(DEPTH);
    logic [WIDTH-1:0] memory [0:DEPTH-1];
    logic [PTR_W-1:0] write_ptr;
    logic [PTR_W-1:0] read_ptr;

    assign full = (level == DEPTH);
    assign empty = (level == 0);
    assign pop_data = memory[read_ptr];

    always_ff @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            write_ptr <= '0;
            read_ptr <= '0;
            level <= '0;
        end else begin
            if (push && !full) begin
                memory[write_ptr] <= push_data;
                write_ptr <= write_ptr + 1'b1;
            end
            if (pop && !empty)
                read_ptr <= read_ptr + 1'b1;
            case ({push && !full, pop && !empty})
                2'b10: level <= level + 1'b1;
                2'b01: level <= level - 1'b1;
                default: level <= level;
            endcase
        end
    end

    property p_level_in_range;
        @(posedge clk) disable iff (!rst_n) level <= DEPTH;
    endproperty
    assert property (p_level_in_range);
endmodule
