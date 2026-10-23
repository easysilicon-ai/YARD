// Yard team, 2026-09-09, v0.1.0: self-checking multi-instance simulation fixture.
`timescale 1ns/1ps
module tb;
    logic clk = 0;
    logic rst_n = 0;
    wire [7:0] count0;
    wire [11:0] count1;
    wire [7:0] \status.ready ;
    assign \status.ready = count0;
    counter #(.WIDTH(8), .STEP(1)) u0 (.clk, .rst_n, .count(count0));
    counter #(.WIDTH(12), .STEP(3)) u1 (.clk, .rst_n, .count(count1));
    for (genvar lane = 0; lane < 2; lane++) begin : lanes
        wire [7:0] value;
        counter #(.STEP(lane+1)) unit_counter (.clk, .rst_n, .count(value));
    end
    always #5 clk = ~clk;
    initial begin
        $dumpfile("wave.fst");
        $dumpvars(0, tb);
        repeat (2) @(negedge clk);
        rst_n = 1;
        repeat (20) @(negedge clk);
        if (count0 != 20 || count1 != 60) $fatal(1, "counter mismatch");
        $display("YARD_DEMO_PASS");
        $finish;
    end
endmodule
