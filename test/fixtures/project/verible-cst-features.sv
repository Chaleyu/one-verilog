// 中文注释 🚀 keeps Verible byte offsets different from JavaScript offsets.
`define MAKE_LEAF(instance) leaf u_macro (.clk(clk), .data_i(data_i), .data_o(data_o), .pad())

module leaf #(
    parameter int WIDTH = 8,
    WIDTH_COPY = WIDTH,
    parameter integer RESET_VALUE = 0
) (
    input  logic clk,
    input  logic [WIDTH-1:0] data_i,
    output logic [WIDTH-1:0] data_o,
    inout  wire pad
);
endmodule

module mid #(
    parameter int WIDTH = 4
) (
    input  logic clk,
    input  logic [WIDTH-1:0] data_i,
    output logic [WIDTH-1:0] data_o
);
  leaf #(
      .WIDTH(
          WIDTH + 1
      ),
      .RESET_VALUE(2)
  ) u_named_params (
      .clk(clk),
      .data_i(data_i),
      .data_o(data_o),
      .pad()
  );

  leaf #(9) u_positional_params (clk, data_i, data_o);

  generate
    if (WIDTH > 2) begin : g_wide
      leaf #(.WIDTH(WIDTH - 1)) u_generated (clk, data_i, data_o);
    end
  endgenerate

  `MAKE_LEAF(u_macro)
endmodule

module top (
    input  logic clk,
    input  logic [3:0] a, b,
    output logic [3:0] y
);
  mid #(.WIDTH(4)) u_mid (
      .clk(clk),
      .data_i(a),
      .data_o(y)
  );
endmodule
