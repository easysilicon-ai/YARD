module trace_leaf(input logic clk, en, input logic [7:0] din,
                  output logic [7:0] dout, output logic valid);
  function automatic logic [7:0] increment(input logic [7:0] value);
    return value + 1;
  endfunction
  task automatic announce(input logic flag);
    if (flag) $display("valid");
  endtask
  always_ff @(posedge clk) begin
    if (en) dout <= increment(din);
    else dout <= '0;
    valid <= en;
    announce(en);
  end
endmodule
module trace_top(input logic clk, enable, input logic [15:0] data,
                 output logic [7:0] result, output logic ready);
  logic [7:0] intermediate;
  logic first_valid;
  trace_leaf a(.clk, .en(enable), .din({data[3:0], data[11:8]}),
               .dout(intermediate), .valid(first_valid));
  trace_leaf b(.clk, .en(first_valid), .din(intermediate),
               .dout(result), .valid(ready));
endmodule
