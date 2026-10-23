`timescale 1ns/1ps
module complex_soc_tb;
    localparam int PACKETS = 96;
    logic clk = 1'b0;
    logic rst_n = 1'b0;
    logic psel, penable, pwrite;
    logic [11:0] paddr;
    logic [31:0] pwdata, prdata;
    logic pready;
    logic stream_in_valid, stream_in_ready;
    logic [31:0] stream_in_data;
    logic stream_out_valid, stream_out_ready;
    logic [31:0] stream_out_data;
    logic irq;
    logic [31:0] expected [0:PACKETS-1];
    int sent_count = 0;
    int received_count = 0;
    int ready_cycle = 0;

    mini_soc #(.NUM_LANES(4), .FIFO_DEPTH(8)) dut (.*);

    always #5 clk = ~clk;

    function automatic logic [31:0] expected_mix(
        input logic [31:0] data,
        input logic [31:0] key,
        input logic [7:0] seq
    );
        expected_mix = {data[23:0], data[31:24]} ^ key ^ {24'h0, seq};
    endfunction

    task automatic apb_write(input logic [11:0] address, input logic [31:0] data);
        @(negedge clk);
        psel = 1'b1; penable = 1'b1; pwrite = 1'b1;
        paddr = address; pwdata = data;
        @(posedge clk);
        assert (pready) else $fatal(1, "APB write stalled");
        @(negedge clk);
        psel = 1'b0; penable = 1'b0; pwrite = 1'b0;
    endtask

    task automatic apb_read(input logic [11:0] address, output logic [31:0] data);
        @(negedge clk);
        psel = 1'b1; penable = 1'b1; pwrite = 1'b0; paddr = address;
        @(posedge clk);
        assert (pready) else $fatal(1, "APB read stalled");
        data = prdata;
        @(negedge clk);
        psel = 1'b0; penable = 1'b0;
    endtask

    task automatic send_word(input logic [31:0] data);
        expected[sent_count] = expected_mix(data, 32'h1357_9bdf, sent_count[7:0]);
        @(negedge clk);
        stream_in_data = data;
        stream_in_valid = 1'b1;
        do @(posedge clk); while (!stream_in_ready);
        sent_count++;
        @(negedge clk);
        stream_in_valid = 1'b0;
    endtask

    always_ff @(posedge clk) begin
        if (!rst_n) begin
            ready_cycle <= 0;
            stream_out_ready <= 1'b0;
        end else begin
            ready_cycle <= ready_cycle + 1;
            stream_out_ready <= ((ready_cycle % 5) != 2);
            if (stream_out_valid && stream_out_ready) begin
                assert (stream_out_data == expected[received_count])
                    else $fatal(1, "packet %0d mismatch: got %08x expected %08x",
                                received_count, stream_out_data, expected[received_count]);
                received_count <= received_count + 1;
            end
        end
    end

    initial begin
        logic [31:0] readback;
        psel = 0; penable = 0; pwrite = 0; paddr = '0; pwdata = '0;
        stream_in_valid = 0; stream_in_data = '0;
        $dumpfile("complex_soc.fst");
        $dumpvars(0, complex_soc_tb);
        repeat (5) @(posedge clk);
        rst_n = 1'b1;

        apb_write(12'h004, 32'h1357_9bdf);
        apb_write(12'h008, 32'h0000_000f);
        apb_write(12'h00c, 32'h0000_0007);
        apb_write(12'h000, 32'h0000_0001);

        for (int packet = 0; packet < PACKETS; packet++)
            send_word(32'h1020_3000 + packet * 32'h0101_0011);

        wait (received_count == PACKETS);
        repeat (4) @(posedge clk);
        apb_read(12'h100, readback);
        assert (readback == PACKETS) else $fatal(1, "processed_count=%0d", readback);
        apb_read(12'h10c, readback);
        assert (readback[0]) else $fatal(1, "packet interrupt did not latch");
        assert (irq) else $fatal(1, "IRQ did not assert");
        apb_write(12'h010, 32'h0000_0007);
        repeat (2) @(posedge clk);
        assert (!irq) else $fatal(1, "IRQ did not clear");
        $display("YARD_COMPLEX_SOC_PASS packets=%0d", received_count);
        $finish;
    end

    initial begin
        #100000;
        $fatal(1, "complex SoC test timed out");
    end
endmodule
