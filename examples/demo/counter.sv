// Yard team, 2026-09-09, v0.1.0: parameterized counter for navigation verification.
`timescale 1ns/1ps
module counter #(
    parameter int WIDTH = 8,
    parameter int STEP = 1
) (
    input logic clk,
    input logic rst_n,
    output logic [WIDTH-1:0] count
);
    always_ff @(posedge clk) begin
        if (!rst_n) count <= '0;
        else count <= count + WIDTH'(STEP);
    end
endmodule
