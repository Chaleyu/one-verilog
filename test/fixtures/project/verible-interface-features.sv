interface bus_if #(
  parameter int WIDTH = 8
) (
  input logic clk
);
  logic [WIDTH-1:0] data;
  logic valid;

  modport src (
    output data,
    output valid,
    input clk
  );

  modport snk (
    input data,
    input valid,
    input clk
  );
endinterface

module interface_user (
  bus_if.snk bus,
  input logic clk
);
  logic [7:0] payload;
  always_ff @(posedge clk) begin
    payload <= bus.data;
  end
endmodule
