module assumptions_only(input wire clk, input wire en);
    always @(posedge clk)
        assume (en);
endmodule
