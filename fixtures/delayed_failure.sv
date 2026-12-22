// The fifth increment reveals the bug. A short BMC must not claim proof.
module delayed_failure(input wire clk);
    reg [3:0] count = 0;
    always @(posedge clk) begin
        count <= count + 1;
        assert (count < 5);
    end
endmodule
