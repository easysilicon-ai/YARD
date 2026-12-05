`timescale 1ns/1ps

module array_reader (
    input logic [7:0] values [9:12],
    input logic [1:0] index,
    output logic [7:0] selected,
    output logic [7:0] other,
    output logic [7:0] dynamic_value
);
    assign selected = values[11];
    assign other = values[9];
    assign dynamic_value = values[9 + index];
endmodule

module array_trace_top (
    input logic [7:0] data [5:8],
    input logic [7:0] matrix [3:0][-1:1],
    input logic [1:0] index,
    output logic [7:0] first,
    output logic [7:0] selected,
    output logic [7:0] other,
    output logic [7:0] dynamic_value,
    output logic [7:0] nested,
    output logic [7:0] nested_other,
    output logic [7:0] saved,
    output logic [7:0] whole [5:8]
);
    assign first = data[7];
    assign nested = matrix[2][-1];
    assign nested_other = matrix[2][1];
    assign whole = data;
    always_comb begin
        saved = '0;
        if (data[7] != 0) saved = 8'hff;
    end
    array_reader dut(.values(data), .index(index), .selected(selected),
                     .other(other), .dynamic_value(dynamic_value));
endmodule
