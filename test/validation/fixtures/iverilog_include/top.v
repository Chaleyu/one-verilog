`include "defs.vh"

`ifdef VALIDATION_ENABLED
module validation_top (
  input wire [`INPUT_WIDTH-1:0] source,
  output wire [`INPUT_WIDTH-1:0] sink
);
  validation_dep u_dep (
    .source(source),
    .sink(sink)
  );
endmodule
`endif
