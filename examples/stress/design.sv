/**
 * Module: yard_stress_leaf / yard_stress_top
 * Description: Deterministic hierarchy and static-index capacity workload.
 * Author: Yard project
 * Date: 2026-09-09
 * Version: 1.0.0
 * Changelog: v1.0.0 - Initial M4 performance fixture.
 */
`timescale 1ns/1ps

module yard_stress_leaf (
    input  logic        clk,
    input  logic [31:0] data_in,
    output logic [31:0] data_out
);
    logic [31:0] state_0, state_1, state_2, state_3;
    logic [31:0] state_4, state_5, state_6, state_7;

    always_ff @(posedge clk) state_0 <= data_in + 32'd1;
    always_ff @(posedge clk) state_1 <= state_0 + 32'd2;
    always_ff @(posedge clk) state_2 <= state_1 + 32'd3;
    always_ff @(posedge clk) state_3 <= state_2 + 32'd4;
    always_ff @(posedge clk) state_4 <= state_3 + 32'd5;
    always_ff @(posedge clk) state_5 <= state_4 + 32'd6;
    always_ff @(posedge clk) state_6 <= state_5 + 32'd7;
    always_ff @(posedge clk) state_7 <= state_6 + 32'd8;
    assign data_out = state_7 ^ state_4 ^ state_0;
endmodule

module yard_stress_top #(
    parameter int COUNT = 4096
) (
    input  logic        clk,
    input  logic [31:0] seed,
    output logic [31:0] result
);
    logic [31:0] chain [COUNT+1];
    assign chain[0] = seed;
    for (genvar index = 0; index < COUNT; ++index) begin : generated_leaf
        yard_stress_leaf leaf (
            .clk      (clk),
            .data_in  (chain[index]),
            .data_out (chain[index+1])
        );
    end
    assign result = chain[COUNT];
endmodule
