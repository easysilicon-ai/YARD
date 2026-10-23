module irq_controller (
    input  logic clk,
    input  logic rst_n,
    input  logic [2:0] sources,
    input  logic [2:0] enable,
    input  logic [2:0] clear,
    output logic [2:0] pending,
    output logic irq
);
    always_ff @(posedge clk or negedge rst_n) begin
        if (!rst_n)
            pending <= '0;
        else
            pending <= (pending | sources) & ~clear;
    end
    assign irq = |(pending & enable);
endmodule
