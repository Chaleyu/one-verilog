module top (
  input wire clk,
  input wire data_i,
  output wire data_o
);
  reg captured;
  always @(posedge clk)
    captured <= data_i;
  assign data_o = captured;
endmodule
