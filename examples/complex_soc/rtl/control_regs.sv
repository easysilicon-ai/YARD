// Small APB-like control/status register block.
module control_regs #(
    parameter int NUM_LANES = 4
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
    output logic enable,
    output logic [31:0] xor_key,
    output logic [NUM_LANES-1:0] lane_mask,
    output logic [2:0] irq_enable,
    output logic [2:0] irq_clear,
    input  logic [31:0] processed_count,
    input  logic [31:0] checksum,
    input  logic [31:0] telemetry_sum,
    input  logic [2:0] irq_pending
);
    wire access = psel && penable;
    wire write_access = access && pwrite;

    assign pready = 1'b1;

    always_ff @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            enable <= 1'b0;
            xor_key <= 32'h0;
            lane_mask <= '1;
            irq_enable <= 3'b111;
            irq_clear <= '0;
        end else begin
            irq_clear <= '0;
            if (write_access) begin
                unique case (paddr)
                    12'h000: enable <= pwdata[0];
                    12'h004: xor_key <= pwdata;
                    12'h008: lane_mask <= pwdata[NUM_LANES-1:0];
                    12'h00c: irq_enable <= pwdata[2:0];
                    12'h010: irq_clear <= pwdata[2:0];
                    default: ;
                endcase
            end
        end
    end

    always_comb begin
        unique case (paddr)
            12'h000: prdata = {31'b0, enable};
            12'h004: prdata = xor_key;
            12'h008: prdata = {{(32-NUM_LANES){1'b0}}, lane_mask};
            12'h00c: prdata = {29'b0, irq_enable};
            12'h100: prdata = processed_count;
            12'h104: prdata = checksum;
            12'h108: prdata = telemetry_sum;
            12'h10c: prdata = {29'b0, irq_pending};
            default: prdata = 32'hdead_beef;
        endcase
    end
endmodule
